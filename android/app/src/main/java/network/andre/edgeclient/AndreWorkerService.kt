package network.andre.edgeclient

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service               // ← FIXED: was ForegroundService (doesn't exist)
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * ANDRE Worker Daemon — Android Foreground Service
 *
 * Must extend Service, NOT ForegroundService (which is not a real class).
 * Must be declared in AndroidManifest.xml with:
 *   <service android:name=".AndreWorkerService"
 *            android:foregroundServiceType="dataSync" />
 *
 * FIXES vs v0:
 *   - Extends Service (correct)
 *   - onBind() implemented (required abstract method)
 *   - Notification channel created (required Android 8+)
 *   - BatteryManager.isCharging → correct API via sticky broadcast
 *   - gatewayApi → GatewayApiClient (now defined)
 *   - OnnxEngine extracted into own class
 *   - Golden Triangle includes thermal hysteresis to prevent oscillation
 */
class AndreWorkerService : Service() {

    companion object {
        private const val TAG              = "ANDRE.Worker"
        private const val NOTIFICATION_ID  = 1
        private const val CHANNEL_ID       = "andre_worker"
        private const val CHANNEL_NAME     = "ANDRE Node"

        // Thermal hysteresis: don't resume until temp drops to LIGHT from MODERATE
        private var thermalCoolingDown = false
    }

    private val jobScope = CoroutineScope(Dispatchers.IO + Job())
    private lateinit var powerManager:        PowerManager
    private lateinit var batteryManager:      BatteryManager
    private lateinit var connectivityManager: ConnectivityManager
    private lateinit var onnxEngine:          OnnxEngine

    // ── Lifecycle ────────────────────────────────────────────────────────────

    override fun onCreate() {
        super.onCreate()
        powerManager        = getSystemService(POWER_SERVICE)        as PowerManager
        batteryManager      = getSystemService(BATTERY_SERVICE)      as BatteryManager
        connectivityManager = getSystemService(CONNECTIVITY_SERVICE) as ConnectivityManager

        createNotificationChannel()

        // Load the model — will crash loudly if onboarding hasn't run yet.
        // That crash is intentional: do not silently run without the model.
        onnxEngine = OnnxEngine(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startForeground(NOTIFICATION_ID, buildNotification("ANDRE Node: Waiting for compute jobs…"))
        startWorkerLoop()
        return START_STICKY   // OS restarts the service if it's killed
    }

    // Required for Service subclasses that are not bound
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        // Android LMK is about to kill us — release the ONNX session gracefully
        // so the job times out cleanly rather than leaving the contract in limbo.
        if (level >= TRIM_MEMORY_RUNNING_CRITICAL) {
            Log.w(TAG, "LMK pressure (level=$level) — releasing ONNX session")
            onnxEngine.close()
            stopSelf()
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        jobScope.cancel()
        onnxEngine.close()
        Log.i(TAG, "Worker destroyed.")
    }

    // ── Worker Loop ──────────────────────────────────────────────────────────

    private fun startWorkerLoop() {
        jobScope.launch {
            while (isActive) {
                when {
                    isGoldenTriangleMet() -> {
                        Log.i(TAG, "✓ Golden Triangle met. Polling gateway…")
                        updateNotification("ANDRE Node: Active — polling for jobs")

                        val job = GatewayApiClient.pollForJob()
                        if (job != null) {
                            Log.i(TAG, "Job ${job.id} acquired. Running inference…")
                            updateNotification("ANDRE Node: Computing job ${job.id}")
                            executeAndSubmit(job)
                        } else {
                            delay(5_000)   // No jobs; check again in 5s
                        }
                    }
                    else -> {
                        Log.w(TAG, "✗ Golden Triangle not met. Sleeping 60s.")
                        updateNotification("ANDRE Node: Idle (waiting for charger/Wi-Fi)")
                        delay(60_000)
                    }
                }
            }
        }
    }

    // ── Golden Triangle ───────────────────────────────────────────────────────

    /**
     * All four conditions must be true before the node accepts any job.
     * Enforces the spec's "micro-server" operating mode.
     */
    private fun isGoldenTriangleMet(): Boolean {
        // 1. Plugged into a charger
        //    FIXED: BatteryManager.isCharging doesn't exist.
        //    The correct approach is reading the sticky ACTION_BATTERY_CHANGED broadcast.
        val batteryStatus = registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val chargingStatus = batteryStatus?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val isCharging = chargingStatus == BatteryManager.BATTERY_STATUS_CHARGING
                      || chargingStatus == BatteryManager.BATTERY_STATUS_FULL

        // 2. Battery > 50%
        val batteryPct = batteryManager.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
        val hasJuice   = batteryPct > 50

        // 3. Unmetered Wi-Fi
        val network    = connectivityManager.activeNetwork
        val caps       = connectivityManager.getNetworkCapabilities(network)
        val isUnmetered = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) == true
                       && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)

        // 4. Thermal headroom (with hysteresis to prevent rapid on/off oscillation)
        val thermal = powerManager.currentThermalStatus
        if (thermal >= PowerManager.THERMAL_STATUS_MODERATE) {
            if (!thermalCoolingDown) {
                Log.w(TAG, "Thermal status $thermal — entering cool-down")
                thermalCoolingDown = true
            }
        } else if (thermal <= PowerManager.THERMAL_STATUS_LIGHT && thermalCoolingDown) {
            Log.i(TAG, "Thermal status recovered — resuming")
            thermalCoolingDown = false
        }
        val isCool = !thermalCoolingDown

        Log.d(TAG, "Golden Triangle: charging=$isCharging battery=${batteryPct}% " +
                   "wifi=$isUnmetered thermal=${thermal}(cool=$isCool)")

        return isCharging && hasJuice && isUnmetered && isCool
    }

    // ── Execution ─────────────────────────────────────────────────────────────

    private suspend fun executeAndSubmit(job: AndreJob) {
        // Re-check thermal immediately before a compute-heavy operation
        if (powerManager.currentThermalStatus >= PowerManager.THERMAL_STATUS_MODERATE) {
            Log.e(TAG, "Thermal threshold exceeded mid-execution. Abandoning job ${job.id}.")
            return  // Job re-enters the gateway queue after its claim timeout
        }

        try {
            val startMs = System.currentTimeMillis()
            val result  = onnxEngine.runInference(job.prompt)
            val durationMs = System.currentTimeMillis() - startMs

            Log.i(TAG, "Inference done in ${durationMs}ms. Hash: ${result.hash}")

            // The provider address would come from a stored wallet in production
            val providerAddress = "0xANDRE_NODE_ADDRESS"

            val accepted = GatewayApiClient.submitResult(
                jobId           = job.id,
                outputHash      = result.hash,
                outputText      = result.text,
                providerAddress = providerAddress,
            )

            if (accepted) {
                Log.i(TAG, "Job ${job.id} accepted. Optimistic window started.")
                updateNotification("ANDRE Node: Job ${job.id} submitted — awaiting settlement")
            }
        } catch (e: Exception) {
            // Execution failure means we lose the bounty but keep our stake
            // (we simply never submitted, so no fraud proof can be raised)
            Log.e(TAG, "Execution error on job ${job.id}. Bounty forfeited.", e)
        }
    }

    // ── Notifications ─────────────────────────────────────────────────────────

    private fun createNotificationChannel() {
        // Required for Android 8.0+ (API 26)
        val channel = NotificationChannel(
            CHANNEL_ID,
            CHANNEL_NAME,
            NotificationManager.IMPORTANCE_LOW    // Silent — no sound/vibration
        ).apply {
            description = "ANDRE background worker status"
        }
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(channel)
    }

    private fun buildNotification(text: String): Notification =
        Notification.Builder(this, CHANNEL_ID)
            .setContentTitle("ANDRE Node")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setOngoing(true)
            .build()

    private fun updateNotification(text: String) {
        val nm = getSystemService(NotificationManager::class.java)
        nm.notify(NOTIFICATION_ID, buildNotification(text))
    }
}

// ── Data class for gateway job payloads ───────────────────────────────────────
data class AndreJob(
    val id:         String,
    val promptHash: String,
    val prompt:     String,
    val bountyUsdc: Double,
)
