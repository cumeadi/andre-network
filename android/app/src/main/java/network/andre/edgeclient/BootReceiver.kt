package network.andre.edgeclient

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log

/**
 * Restarts the ANDRE worker after a device reboot or app update.
 * Declared in AndroidManifest.xml with BOOT_COMPLETED + MY_PACKAGE_REPLACED.
 *
 * The Golden Triangle check inside the service itself ensures we don't
 * immediately start consuming battery — we only start working once
 * the device is plugged in, on Wi-Fi, and thermally stable.
 */
class BootReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        val validActions = setOf(
            Intent.ACTION_BOOT_COMPLETED,
            Intent.ACTION_MY_PACKAGE_REPLACED,
        )
        if (intent.action !in validActions) return

        Log.i("ANDRE.Boot", "Boot/update received — starting worker service")

        val serviceIntent = Intent(context, AndreWorkerService::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            // API 26+: must use startForegroundService() for background-started services
            context.startForegroundService(serviceIntent)
        } else {
            context.startService(serviceIntent)
        }
    }
}
