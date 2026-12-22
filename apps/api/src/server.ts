import { createApp } from "./app.js";
import { initializeCredentialEncryptionConfig } from "./security/credential-encryption-config.js";
import { getDefaultAppServices } from "./services.js";

initializeCredentialEncryptionConfig();

const port = Number(process.env.PORT ?? 3001);
const host = process.env.HOST ?? "127.0.0.1";

getDefaultAppServices();

createApp().listen(port, host, () => {
  console.log(`QA Assistant API listening on http://${host}:${port}`);
});
