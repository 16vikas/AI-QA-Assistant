import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export function validateCredentialEncryptionKey(encoded: string | undefined): Buffer {
  if (!encoded) {
    throw new Error("Credential encryption is not configured. Set QA_CREDENTIAL_ENCRYPTION_KEY to a base64-encoded 32-byte secret.");
  }
  const key = Buffer.from(encoded, "base64");
  if (
    key.length !== 32 ||
    key.toString("base64") !== encoded
  ) {
    throw new Error("QA_CREDENTIAL_ENCRYPTION_KEY must be canonical base64 for exactly 32 bytes.");
  }
  return key;
}

export class CredentialVault {
  constructor(private readonly keyProvider: () => string | undefined = () => process.env.QA_CREDENTIAL_ENCRYPTION_KEY) {}

  encrypt(plaintext: string): string {
    const key = this.getKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return `v1.${iv.toString("base64")}.${cipher.getAuthTag().toString("base64")}.${ciphertext.toString("base64")}`;
  }

  decrypt(value: string): string {
    const [version, encodedIv, encodedTag, encodedCiphertext] = value.split(".");
    if (version !== "v1" || !encodedIv || !encodedTag || !encodedCiphertext) {
      throw new Error("Stored credential could not be decrypted.");
    }

    try {
      const decipher = createDecipheriv("aes-256-gcm", this.getKey(), Buffer.from(encodedIv, "base64"));
      decipher.setAuthTag(Buffer.from(encodedTag, "base64"));
      return Buffer.concat([
        decipher.update(Buffer.from(encodedCiphertext, "base64")),
        decipher.final(),
      ]).toString("utf8");
    } catch {
      throw new Error("Stored credential could not be decrypted.");
    }
  }

  private getKey(): Buffer {
    return validateCredentialEncryptionKey(this.keyProvider());
  }
}
