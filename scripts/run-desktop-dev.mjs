import { spawn } from "node:child_process";

const suffix = process.platform === "win32" ? ".exe" : "";
const frontend = new URL(process.env.FRONTEND_DEVSERVER_URL);
frontend.hostname = "127.0.0.1";
const desktop = spawn(`build/bin/ShellAnywhere-dev${suffix}`, {
  stdio: "inherit",
  env: {
    ...process.env,
    FRONTEND_DEVSERVER_URL: frontend.href,
    SHELLANYWHERE_OXEE_URL: process.env.SHELLANYWHERE_OXEE_URL ?? "https://oxee.localhost",
    SHELLANYWHERE_PROVIDER_URL: process.env.SHELLANYWHERE_PROVIDER_URL ?? "https://shell-aw.oxee.localhost/api",
  },
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => desktop.kill(signal));
}
desktop.on("exit", (code) => { process.exitCode = code ?? 1; });
