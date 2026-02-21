package network.andre.edgeclient

import android.util.Log
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * Minimal HTTP client for the ANDRE Gateway API.
 * Production: replace with Retrofit + OkHttp.
 */
object GatewayApiClient {

    private const val TAG          = "ANDRE.GatewayApi"
    private const val BASE_URL     = "http://YOUR_GATEWAY_HOST:3001"  // Override via BuildConfig
    private const val POLL_TIMEOUT = 10_000   // 10s per polling request

    // ── Polling: fetch the next available queued job ───────────────────────
    suspend fun pollForJob(): AndreJob? = withContext(Dispatchers.IO) {
        try {
            val conn = openGet("/v1/inference/jobs")
            if (conn.responseCode == 204) return@withContext null  // No jobs available
            if (conn.responseCode != 200) {
                Log.w(TAG, "pollForJob: ${conn.responseCode}")
                return@withContext null
            }
            val body = conn.inputStream.bufferedReader().readText()
            val json = JSONObject(body)
            AndreJob(
                id         = json.getString("job_id"),
                promptHash = json.getString("prompt_hash"),
                prompt     = json.getString("prompt"),
                bountyUsdc = json.getDouble("bounty_usdc"),
            )
        } catch (e: Exception) {
            Log.e(TAG, "pollForJob failed", e)
            null
        }
    }

    // ── Submit the inference result back to the gateway ────────────────────
    suspend fun submitResult(
        jobId:          String,
        outputHash:     String,
        outputText:     String,
        providerAddress: String,
    ): Boolean = withContext(Dispatchers.IO) {
        try {
            val payload = JSONObject().apply {
                put("job_id",           jobId)
                put("output_hash",      outputHash)
                put("output",           outputText)
                put("provider_address", providerAddress)
            }
            val conn = openPost("/v1/inference/submit", payload.toString())
            val success = conn.responseCode == 200
            if (!success) Log.w(TAG, "submitResult: ${conn.responseCode}")
            success
        } catch (e: Exception) {
            Log.e(TAG, "submitResult failed", e)
            false
        }
    }

    // ── HTTP helpers ───────────────────────────────────────────────────────
    private fun openGet(path: String): HttpURLConnection {
        val conn = URL("$BASE_URL$path").openConnection() as HttpURLConnection
        conn.requestMethod   = "GET"
        conn.connectTimeout  = POLL_TIMEOUT
        conn.readTimeout     = POLL_TIMEOUT
        return conn
    }

    private fun openPost(path: String, body: String): HttpURLConnection {
        val conn = URL("$BASE_URL$path").openConnection() as HttpURLConnection
        conn.requestMethod   = "POST"
        conn.doOutput        = true
        conn.connectTimeout  = POLL_TIMEOUT
        conn.readTimeout     = POLL_TIMEOUT
        conn.setRequestProperty("Content-Type", "application/json")
        conn.outputStream.use { it.write(body.toByteArray()) }
        return conn
    }
}
