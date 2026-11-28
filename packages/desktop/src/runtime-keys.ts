// CI signs releases with the ARGON_RUNTIME_SIGNING_KEY secret (Ed25519 PKCS#8 PEM).
// Add its matching raw 32-byte public key here as base64 before publishing signed runtimes.
// Never put the private key in the desktop. Multiple public keys allow rotation.
export const RUNTIME_PUBLIC_KEYS: string[] = ["NNrtXQwDXTWnp6ynTYw5LUH713LZxr8jFoVAAQ0fFFo="];
