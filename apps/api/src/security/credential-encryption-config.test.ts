import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initializeCredentialEncryptionConfig } from "./credential-encryption-config.js";
import { CredentialVault, validateCredentialEncryptionKey } from "./credential-vault.js";

const variableName = "QA_CREDENTIAL_ENCRYPTION_KEY";
let temporaryDirectory: string;
let originalKey: string | undefined;

beforeEach(() => {
  originalKey = process.env[variableName];
  delete process.env[variableName];
  temporaryDirectory = mkdtempSync(join(tmpdir(), "qa-credential-config-"));
});

afterEach(() => {
  if (originalKey === undefined) delete process.env[variableName];
  else process.env[variableName] = originalKey;
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

describe("local credential encryption configuration", () => {
  it("generates and persists a secure key, then uses it for encryption", () => {
    const envPath = join(temporaryDirectory, ".env");
    initializeCredentialEncryptionConfig(envPath);

    const encodedKey = process.env[variableName];
    expect(validateCredentialEncryptionKey(encodedKey)).toHaveLength(32);
    expect(readFileSync(envPath, "utf8")).toContain(`${variableName}=${encodedKey}`);

    const vault = new CredentialVault();
    expect(vault.decrypt(vault.encrypt("local-api-secret"))).toBe("local-api-secret");
  });

  it("fills a blank .env setting without adding a duplicate", () => {
    const envPath = join(temporaryDirectory, ".env");
    writeFileSync(envPath, `PORT=3001\n${variableName}=\n`);
    initializeCredentialEncryptionConfig(envPath);

    expect(validateCredentialEncryptionKey(process.env[variableName])).toHaveLength(32);
    expect(readFileSync(envPath, "utf8").match(new RegExp(variableName, "g"))).toHaveLength(1);
  });

  it("loads and preserves an existing valid .env key", () => {
    const envPath = join(temporaryDirectory, ".env");
    const existingKey = Buffer.alloc(32, 7).toString("base64");
    const contents = `PORT=3001\n${variableName}=${existingKey}\n`;
    writeFileSync(envPath, contents);

    initializeCredentialEncryptionConfig(envPath);

    expect(process.env[variableName]).toBe(existingKey);
    expect(readFileSync(envPath, "utf8")).toBe(contents);
  });

  it("preserves a valid process environment key", () => {
    const existingKey = Buffer.alloc(32, 9).toString("base64");
    process.env[variableName] = existingKey;
    const envPath = join(temporaryDirectory, ".env");

    initializeCredentialEncryptionConfig(envPath);

    expect(process.env[variableName]).toBe(existingKey);
    expect(() => readFileSync(envPath, "utf8")).toThrow();
  });

  it("fails clearly and preserves an invalid existing key instead of replacing it", () => {
    const envPath = join(temporaryDirectory, ".env");
    const contents = `${variableName}=invalid-existing-value\n`;
    writeFileSync(envPath, contents);

    expect(() => initializeCredentialEncryptionConfig(envPath))
      .toThrow("QA_CREDENTIAL_ENCRYPTION_KEY must be canonical base64 for exactly 32 bytes.");
    expect(readFileSync(envPath, "utf8")).toBe(contents);
    expect(process.env[variableName]).toBeUndefined();
  });

  it("rejects an invalid process key without changing the saved .env key", () => {
    const envPath = join(temporaryDirectory, ".env");
    const existingKey = Buffer.alloc(32, 4).toString("base64");
    const contents = `${variableName}=${existingKey}\n`;
    writeFileSync(envPath, contents);
    process.env[variableName] = "invalid-process-value";

    expect(() => initializeCredentialEncryptionConfig(envPath))
      .toThrow("QA_CREDENTIAL_ENCRYPTION_KEY must be canonical base64 for exactly 32 bytes.");
    expect(readFileSync(envPath, "utf8")).toBe(contents);
  });
});
