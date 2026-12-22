import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateCredentialEncryptionKey } from "./credential-vault.js";

const variableName = "QA_CREDENTIAL_ENCRYPTION_KEY";
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const defaultEnvPath = resolve(projectRoot, ".env");
const assignmentPattern = /^\s*(?:export\s+)?QA_CREDENTIAL_ENCRYPTION_KEY\s*=(.*)$/;

function parseEnvValue(line: string): string | null {
  const match = line.match(assignmentPattern);
  if (!match) return null;

  const rawValue = match[1].trim();
  if (rawValue.startsWith("\"") || rawValue.startsWith("'")) {
    const quote = rawValue[0];
    const closingQuote = rawValue.indexOf(quote, 1);
    if (closingQuote < 0) return rawValue;
    const trailing = rawValue.slice(closingQuote + 1).trim();
    if (trailing && !trailing.startsWith("#")) return rawValue;
    return rawValue.slice(1, closingQuote);
  }
  return rawValue.split("#", 1)[0].trim();
}

function readFileKey(contents: string): string | undefined {
  const values = contents
    .split(/\r?\n/)
    .map(parseEnvValue)
    .filter((value): value is string => value !== null && value !== "");
  const uniqueValues = [...new Set(values)];
  if (uniqueValues.length > 1) {
    throw new Error("Multiple different QA_CREDENTIAL_ENCRYPTION_KEY values exist in the API .env file.");
  }
  return uniqueValues[0];
}

function withKey(contents: string, key: string): string {
  const lines = contents.split(/\r?\n/);
  const assignmentIndex = lines.findIndex((line) => assignmentPattern.test(line));
  const newline = contents.includes("\r\n") ? "\r\n" : "\n";

  if (assignmentIndex >= 0) {
    const prefix = lines[assignmentIndex].match(/^(\s*(?:export\s+)?QA_CREDENTIAL_ENCRYPTION_KEY\s*=)/)?.[1];
    if (!prefix) throw new Error("The credential encryption setting in the API .env file is malformed.");
    lines[assignmentIndex] = `${prefix}${key}`;
    return lines.join(newline);
  }

  const separator = contents.length === 0 || contents.endsWith("\n") || contents.endsWith("\r") ? "" : newline;
  return `${contents}${separator}QA_CREDENTIAL_ENCRYPTION_KEY=${key}${newline}`;
}

function persistEnvFile(envPath: string, contents: string): void {
  const temporaryPath = `${envPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporaryPath, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temporaryPath, envPath);
  } catch {
    if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    throw new Error("Could not securely save the API .env file. Check its directory permissions.");
  }
}

export function initializeCredentialEncryptionConfig(envPath = defaultEnvPath): void {
  const environmentKey = process.env[variableName];
  if (environmentKey) {
    validateCredentialEncryptionKey(environmentKey);
    return;
  }

  const fileExists = existsSync(envPath);
  const contents = fileExists ? readFileSync(envPath, "utf8") : "";
  const fileKey = readFileKey(contents);
  if (fileKey) {
    validateCredentialEncryptionKey(fileKey);
    process.env[variableName] = fileKey;
    return;
  }

  const generatedKey = randomBytes(32).toString("base64");
  persistEnvFile(envPath, withKey(contents, generatedKey));
  process.env[variableName] = generatedKey;
}
