package com.pocagi.companion

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.Mac
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * The two keys the agent's files depend on. The Rust library calls [mac],
 * [seal] and [unseal] by name. On a phone the keys are [androidKeystore]'s:
 * the app can use them and cannot read them.
 */
class KeyGuard(private val macKey: SecretKey, private val sealKey: SecretKey) {
    fun mac(data: ByteArray): ByteArray = Mac.getInstance("HmacSHA256").run {
        init(macKey)
        doFinal(data)
    }

    /** AES-GCM; the result is the 12-byte IV, then the ciphertext and tag. */
    fun seal(plain: ByteArray): ByteArray {
        val cipher = Cipher.getInstance(GCM)
        cipher.init(Cipher.ENCRYPT_MODE, sealKey)
        return cipher.iv + cipher.doFinal(plain)
    }

    fun unseal(blob: ByteArray): ByteArray {
        val cipher = Cipher.getInstance(GCM)
        cipher.init(Cipher.DECRYPT_MODE, sealKey, GCMParameterSpec(128, blob, 0, IV))
        return cipher.doFinal(blob, IV, blob.size - IV)
    }

    companion object {
        private const val GCM = "AES/GCM/NoPadding"
        private const val IV = 12
        private const val STORE = "AndroidKeyStore"

        /**
         * Keys made on first use. A lost key is remade here, and the files it
         * covered then fail their checks, which refuses everything.
         */
        fun androidKeystore(): KeyGuard {
            val store = KeyStore.getInstance(STORE).apply { load(null) }
            fun key(alias: String, algorithm: String, spec: KeyGenParameterSpec.Builder): SecretKey =
                store.getKey(alias, null) as SecretKey?
                    ?: KeyGenerator.getInstance(algorithm, STORE).run {
                        init(spec.build())
                        generateKey()
                    }
            val mac = "pocagi.state.mac"
            val seal = "pocagi.device.seal"
            return KeyGuard(
                key(mac, KeyProperties.KEY_ALGORITHM_HMAC_SHA256, KeyGenParameterSpec.Builder(mac, KeyProperties.PURPOSE_SIGN)),
                key(
                    seal,
                    KeyProperties.KEY_ALGORITHM_AES,
                    KeyGenParameterSpec.Builder(seal, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE),
                ),
            )
        }
    }
}
