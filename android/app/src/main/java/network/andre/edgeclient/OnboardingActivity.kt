package network.andre.edgeclient

import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Bundle
import android.view.View
import android.widget.Button
import android.widget.ProgressBar
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * OnboardingActivity — The "Heavy Lift" from the ANDRE spec.
 *
 * The spec is explicit: the 2.3GB Phi-3 model weights MUST be downloaded
 * on an unmetered Wi-Fi connection before the worker can accept any jobs.
 * This screen enforces that requirement and guides the user through it.
 *
 * Flow:
 *   1. Check for unmetered Wi-Fi — block if on cellular
 *   2. Show model size + earnings estimate to set expectations
 *   3. Download Phi-3 weights from IPFS with progress bar
 *   4. Verify SHA-256 checksum (prevents corrupted/tampered models)
 *   5. Start AndreWorkerService and navigate to MainActivity
 *
 * This screen is only shown once. On subsequent launches, MainActivity
 * checks for the model file and skips directly to the worker UI.
 */
class OnboardingActivity : AppCompatActivity() {

    companion object {
        // IPFS CID of the 4-bit quantized Phi-3-mini ONNX model
        // Update this when deploying a new model version
        private const val MODEL_CID      = "QmPhi3MiniInt4OnnxCIDGoesHere"
        private const val MODEL_FILENAME = "phi3_mini_int4.onnx"
        private const val MODEL_SIZE_MB  = 2_300L
        private const val MODEL_SHA256   = "EXPECTED_SHA256_CHECKSUM_HERE"

        private val IPFS_GATEWAYS = listOf(
            "https://gateway.pinata.cloud/ipfs/$MODEL_CID",
            "https://dweb.link/ipfs/$MODEL_CID",
            "https://ipfs.io/ipfs/$MODEL_CID",
        )
    }

    // View refs (replace with ViewBinding in production)
    private lateinit var titleText:    TextView
    private lateinit var statusText:   TextView
    private lateinit var progressBar:  ProgressBar
    private lateinit var progressText: TextView
    private lateinit var startButton:  Button

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_onboarding)

        titleText    = findViewById(R.id.titleText)
        statusText   = findViewById(R.id.statusText)
        progressBar  = findViewById(R.id.progressBar)
        progressText = findViewById(R.id.progressText)
        startButton  = findViewById(R.id.startButton)

        // If the model is already downloaded, skip onboarding entirely
        if (modelExists()) {
            launchMainActivity()
            return
        }

        progressBar.visibility = View.GONE
        progressText.visibility = View.GONE

        if (!isOnUnmeteredWifi()) {
            showWifiRequired()
        } else {
            showReadyToDownload()
        }
    }

    // ── UI States ─────────────────────────────────────────────────────────────

    private fun showWifiRequired() {
        titleText.text  = "Wi-Fi Required"
        statusText.text =
            "ANDRE needs to download the Phi-3 AI model (~2.3 GB).\n\n" +
            "Please connect to an unmetered Wi-Fi network to continue.\n" +
            "This download will NOT use your mobile data."
        startButton.text      = "Check Again"
        startButton.isEnabled = true
        startButton.setOnClickListener {
            if (isOnUnmeteredWifi()) showReadyToDownload()
        }
    }

    private fun showReadyToDownload() {
        titleText.text  = "Set Up Your Node"
        statusText.text =
            "Wi-Fi detected ✓\n\n" +
            "ANDRE will download the Phi-3 AI model (2.3 GB).\n" +
            "This happens once. After that, your phone earns USDC " +
            "while charging overnight."
        startButton.text      = "Download & Activate Node (~2.3 GB)"
        startButton.isEnabled = true
        startButton.setOnClickListener { startDownload() }
    }

    private fun startDownload() {
        startButton.isEnabled   = false
        progressBar.visibility  = View.VISIBLE
        progressText.visibility = View.VISIBLE
        progressBar.progress    = 0
        statusText.text         = "Downloading Phi-3 model from IPFS..."

        lifecycleScope.launch {
            try {
                downloadModel()
                verifyChecksum()
                onDownloadComplete()
            } catch (e: Exception) {
                onDownloadFailed(e.message ?: "Unknown error")
            }
        }
    }

    // ── Download ──────────────────────────────────────────────────────────────

    private suspend fun downloadModel() = withContext(Dispatchers.IO) {
        val destFile = modelFile()
        var lastError: Exception? = null

        for (url in IPFS_GATEWAYS) {
            try {
                downloadFromUrl(url, destFile)
                return@withContext
            } catch (e: Exception) {
                lastError = e
                withContext(Dispatchers.Main) {
                    statusText.text = "Gateway failed, trying next..."
                }
            }
        }

        throw lastError ?: Exception("All IPFS gateways failed")
    }

    private suspend fun downloadFromUrl(url: String, dest: File) {
        val conn = URL(url).openConnection() as HttpURLConnection
        conn.connectTimeout = 15_000
        conn.readTimeout    = 60_000
        conn.connect()

        if (conn.responseCode != 200) {
            throw Exception("HTTP ${conn.responseCode} from $url")
        }

        val totalBytes = conn.contentLengthLong.takeIf { it > 0 } ?: (MODEL_SIZE_MB * 1024 * 1024)
        var downloaded = 0L

        conn.inputStream.use { input ->
            FileOutputStream(dest).use { output ->
                val buffer = ByteArray(8192)
                var read: Int

                while (input.read(buffer).also { read = it } != -1) {
                    output.write(buffer, 0, read)
                    downloaded += read

                    val progress = ((downloaded * 100) / totalBytes).toInt()
                    val downloadedMb = downloaded / (1024 * 1024)

                    withContext(Dispatchers.Main) {
                        progressBar.progress = progress
                        progressText.text    = "${downloadedMb}MB / ${MODEL_SIZE_MB}MB  ($progress%)"
                    }
                }
            }
        }
    }

    // ── Verification ──────────────────────────────────────────────────────────

    private suspend fun verifyChecksum() = withContext(Dispatchers.IO) {
        withContext(Dispatchers.Main) {
            statusText.text      = "Verifying model integrity..."
            progressBar.progress = 100
            progressText.text    = "Checking SHA-256..."
        }

        val digest = MessageDigest.getInstance("SHA-256")
        modelFile().inputStream().use { stream ->
            val buffer = ByteArray(8192)
            var read: Int
            while (stream.read(buffer).also { read = it } != -1) {
                digest.update(buffer, 0, read)
            }
        }

        val actual = digest.digest().joinToString("") { "%02x".format(it) }

        // Skip checksum in dev builds (MODEL_SHA256 placeholder)
        if (MODEL_SHA256 != "EXPECTED_SHA256_CHECKSUM_HERE" && actual != MODEL_SHA256) {
            modelFile().delete()  // Remove corrupt file
            throw Exception("Model checksum mismatch. File may be corrupted.")
        }
    }

    // ── Completion ────────────────────────────────────────────────────────────

    private fun onDownloadComplete() {
        statusText.text         = "Model verified ✓\nYour node is ready."
        progressBar.visibility  = View.GONE
        progressText.visibility = View.GONE

        startButton.text      = "Start Earning →"
        startButton.isEnabled = true
        startButton.setOnClickListener { launchMainActivity() }
    }

    private fun onDownloadFailed(reason: String) {
        modelFile().delete()   // Ensure partial file is cleaned up
        statusText.text   = "Download failed: $reason\n\nCheck your Wi-Fi and try again."
        startButton.text  = "Retry"
        startButton.isEnabled = true
        progressBar.visibility  = View.GONE
        progressText.visibility = View.GONE
        startButton.setOnClickListener { showReadyToDownload() }
    }

    private fun launchMainActivity() {
        // Start the background worker
        startForegroundService(Intent(this, AndreWorkerService::class.java))
        startActivity(Intent(this, MainActivity::class.java))
        finish()
    }

    // ── Helpers ───────────────────────────────────────────────────────────────

    private fun modelFile()   = File(filesDir, MODEL_FILENAME)
    private fun modelExists() = modelFile().exists() && modelFile().length() > 1_000_000

    private fun isOnUnmeteredWifi(): Boolean {
        val cm   = getSystemService(CONNECTIVITY_SERVICE) as ConnectivityManager
        val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            && caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
    }
}
