package app.filehop.companion

import org.bouncycastle.asn1.sec.SECNamedCurves
import org.bouncycastle.crypto.generators.SCrypt
import org.bouncycastle.math.ec.FixedPointCombMultiplier
import org.bouncycastle.util.BigIntegers
import java.math.BigInteger
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

// RFC 9382 P-256/SHA-256/HKDF/HMAC. Bouncy Castle supplies all curve and scrypt operations.
internal class Spake2(private val w: BigInteger, private val nonce: BigInteger = privateScalar()) {
    private val local = multiply(parameters.g, nonce).add(multiply(maskA, w))
    val point: String = local.getEncoded(false).hexBytes()

    fun finish(hostPoint: String, joiner: ByteArray, host: ByteArray, aad: ByteArray): Confirmations {
        require(Regex("04[a-f0-9]{128}").matches(hostPoint)) { "Invalid SPAKE2 point." }
        val peer = parameters.curve.decodePoint(hostPoint.hexBytes())
        val shared = multiply(peer.subtract(multiply(maskB, w)), nonce)
        require(!shared.isInfinity) { "Invalid SPAKE2 point." }
        val transcript = listOf(joiner, host, local.getEncoded(false), peer.getEncoded(false),
            shared.getEncoded(false), BigIntegers.asUnsignedByteArray(32, w))
            .fold(ByteArray(0)) { result, value -> result + element(value) }
        val key = MessageDigest.getInstance("SHA-256").digest(transcript).copyOfRange(16, 32)
        val extract = hmac(ByteArray(32), key)
        val confirmation = hmac(extract, "ConfirmationKeys".toByteArray() + aad + byteArrayOf(1))
        return Confirmations(
            hmac(confirmation.copyOfRange(0, 16), transcript).hexBytes(),
            hmac(confirmation.copyOfRange(16, 32), transcript).hexBytes(),
        )
    }

    data class Confirmations(val joiner: String, val host: String)

    companion object {
        private val parameters = SECNamedCurves.getByName("secp256r1")
        private val maskA = parameters.curve.decodePoint("02886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12f".hexBytes())
        private val maskB = parameters.curve.decodePoint("03d8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f98baa1292b49".hexBytes())
        private fun multiply(point: org.bouncycastle.math.ec.ECPoint, scalar: BigInteger) =
            FixedPointCombMultiplier().multiply(point, scalar)

        fun aad(invitation: String) = "FileHop pairing v2\n$invitation".toByteArray()

        fun scalar(code: String, invitation: String): BigInteger =
            BigInteger(1, SCrypt.generate(code.toByteArray(), aad(invitation), 16384, 8, 1, 40))
                .mod(parameters.n.subtract(BigInteger.ONE)).add(BigInteger.ONE)

        private fun privateScalar() = BigIntegers.createRandomInRange(BigInteger.ONE, parameters.n.subtract(BigInteger.ONE), SecureRandom())

        private fun hmac(key: ByteArray, data: ByteArray) = Mac.getInstance("HmacSHA256").run {
            init(SecretKeySpec(key, "HmacSHA256"))
            doFinal(data)
        }
        private fun element(bytes: ByteArray) =
            ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putLong(bytes.size.toLong()).array() + bytes
    }
}

private fun String.hexBytes() = chunked(2).map { it.toInt(16).toByte() }.toByteArray()
private fun ByteArray.hexBytes() = joinToString("") { "%02x".format(it) }
