package network.andre.edgeclient

import android.content.Context
import android.util.Log
import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import java.io.File
import java.security.MessageDigest

/**
 * Wraps ONNX Runtime Mobile for deterministic Phi-3-mini inference.
 *
 * The model weights (~2.3 GB, 4-bit quantized GGUF converted to ONNX)
 * must already be present in the app's internal storage before this class
 * is instantiated. The onboarding flow handles the Wi-Fi download.
 *
 * NOTE: Real tokenization (BPE → int32 tensor) is abstracted here.
 *       Integrate microsoft/tokenizers or sentencepiece for production.
 */
class OnnxEngine(context: Context) {

    private val tag = "ANDRE.OnnxEngine"

    private val modelPath: String = File(context.filesDir, "phi3_mini_int4.onnx").absolutePath
    private val env: OrtEnvironment = OrtEnvironment.getEnvironment()
    private val session: OrtSession

    init {
        require(File(modelPath).exists()) {
            "Phi-3 model weights not found at $modelPath. Complete onboarding first."
        }
        val opts = OrtSession.SessionOptions().apply {
            // Prefer NPU → GPU → CPU in that priority order
            addNnapi()     // Android NNAPI (delegates to NPU/GPU)
            setIntraOpNumThreads(4)
        }
        session = env.createSession(modelPath, opts)
        Log.i(tag, "ONNX session ready. Input names: ${session.inputNames}")
    }

    /**
     * Run a single inference pass.
     * Returns the decoded output string and its keccak256-equivalent hash.
     */
    fun runInference(prompt: String): InferenceOutput {
        // TODO: Replace with real BPE tokenizer
        val tokenIds = mockTokenize(prompt)
        val tensor   = OnnxTensor.createTensor(env, tokenIds)

        val result  = session.run(mapOf(session.inputNames.first() to tensor))
        val rawData = result[0].value  // Shape: [1, seq_len, vocab_size]

        val outputText = mockDetokenize(rawData)
        val outputHash = sha256(outputText)

        tensor.close()
        result.close()

        return InferenceOutput(text = outputText, hash = outputHash)
    }

    fun close() {
        session.close()
        env.close()
    }

    // ── Stubs (replace with real tokenizer) ───────────────────────────────
    private fun mockTokenize(prompt: String): Array<LongArray> =
        arrayOf(prompt.toByteArray().map { it.toLong() }.toLongArray())

    private fun mockDetokenize(@Suppress("UNUSED_PARAMETER") raw: Any?): String =
        "[Mock inference output — integrate real Phi-3 tokenizer here]"

    private fun sha256(input: String): String {
        val bytes = MessageDigest.getInstance("SHA-256").digest(input.toByteArray())
        return "0x" + bytes.joinToString("") { "%02x".format(it) }
    }
}

data class InferenceOutput(val text: String, val hash: String)
