// Story 16.10: values sealed by the code as it was before keys could be replaced: secrets-vault.ts, the runtime's connections.ts
// and token-vault.ts of v0.6.0, and token-vault.ts of the main branch before this story. Every key here is made up.
export const SEALED_BEFORE = {
  KEYS: {
    vault: "test-only vault key before",
    conn: "test-only connection key before",
    kek: "test-only token key before",
    auth: "test-only auth secret before",
  },
  vault: {
    ciphertext_b64: "C4whT4cYrGvNA29oLA1lbivuupjyAKCvOrJmaMwmk+B0dRyjefjTuHs=",
    iv_b64: "mFfjOyuJsUAUKB/6",
  },
  vaultWithAuthSecret: {
    ciphertext_b64: "l8ZMefMhWhhBKUgQ/ACO0uh5jGDO337m41KJyQSqYXGyNbsxF6IOyZs=",
    iv_b64: "ukVnYlQ52W4K+nuL",
  },
  connection: {
    ciphertext_b64:
      "t+u0nj+7Ji2np704Ay/PBEW35e15uaJMSrdcW/fG0s54dp8fb8MU+UVcdPboSoUwcORnFpTWLHnciOn28EO89eI3E12I6SbXFm4Z2xEmgzLqcaCIuKgXy+aeGNYY40GXfJc22YJuIQ1qWhW77XFW",
    iv_b64: "afLWDIit8cLyHHyw",
  },
  connectionWithVaultKey: {
    ciphertext_b64:
      "FquMsZEl9+K7YgoImrN6jfo+zLPxwxstk1ESUacvtWsgotSP1ia9S6RM8eweKVexiwADiPqX6DF2uLKZdVKksfywHDiw6OyhdeM8mPcfZShsMjYaVuCsqXUVXdXj/+AKuawBXEWkeK1F5yRXc8AF",
    iv_b64: "xrsXz3VmnVe+ju9o",
  },
  connectionWithAuthSecret: {
    ciphertext_b64:
      "UW166le6nObAag+YUBGfhI7zEcvkexD4ELDEVMB9bKsVR0OP0dSABxrQyWc9wwJD+oWI/+Eb5fWZSCdURZGI/hWE68vS0DsUCzH9Coa3v3dLgxV6e+upTZbZRU5H+10LMW6R+Ch9kU+DpIOCduXR",
    iv_b64: "CXlJuYfG+60qIjKH",
  },
  tokenOfV060: {
    ciphertext: "f/1LblU3cZaK9jR6GNNsIQl/SjESsJdrGVTaWCq4g32TmXWw8q0=",
    iv: "EZpDhEWragHsbDUN",
    wrapped_dek: "o0L6e8xIjq1RTnW5OWpV3tU1t2yuqWJoA/EfZbS8wnMTAQD9UbW+AzMT8GCuHC+6",
    dek_iv: "MUP7zuOxf4nsVv1t",
    kek_version: 1,
  },
  tokenOfMain: {
    ciphertext: "S1RI8JV4k5v/27Z7LHzgXVLlk8GoUCpPQYrOO950wueStzvXrOo=",
    iv: "XIPI1TCDYHP07M0L",
    wrapped_dek: "+nxy11O9+g318FpOMCLQtYljS6liFvV6pI3TYTKp3DrXRKuOmHfHbtAbeNPuzpup",
    dek_iv: "d1tdnf3+jxpmSNlS",
    kek_version: 1,
  },
} as const;
