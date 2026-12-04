<!-- 8.5 official release. -->
# Signed Source Packs

This directory holds the Ed25519-signed declarative playback source policy (`hongguo-playback.pack.json` and `hongguo-playback.payload.json`).
The worker loads the signed envelope on startup. Signature verification and update behavior are implemented in [source-pack.js](../src/native/source-pack.js).
