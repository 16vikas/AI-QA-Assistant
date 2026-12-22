import { describe, expect, it } from "vitest";
import { CredentialVault } from "./credential-vault.js";

describe("CredentialVault", () => {
  it("encrypts and decrypts credentials with an externally supplied key", () => {
    const key = Buffer.alloc(32, 11).toString("base64");
    const vault = new CredentialVault(() => key);
    const encrypted = vault.encrypt("api-secret-value");

    expect(encrypted).not.toContain("api-secret-value");
    expect(encrypted.split(".")).toHaveLength(4);
    expect(vault.decrypt(encrypted)).toBe("api-secret-value");
  });

  it("fails closed when the encryption key is missing or invalid", () => {
    expect(() => new CredentialVault(() => undefined).encrypt("secret"))
      .toThrow("Credential encryption is not configured");
    expect(() => new CredentialVault(() => "invalid").encrypt("secret"))
      .toThrow("must be canonical base64 for exactly 32 bytes");
  });

  it("does not reveal encrypted credentials when decryption fails", () => {
    const first = new CredentialVault(() => Buffer.alloc(32, 1).toString("base64"));
    const second = new CredentialVault(() => Buffer.alloc(32, 2).toString("base64"));
    const encrypted = first.encrypt("secret");

    expect(() => second.decrypt(encrypted)).toThrow("Stored credential could not be decrypted.");
  });
});
