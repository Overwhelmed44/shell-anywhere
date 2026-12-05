import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));

const [mode = "build", target] = process.argv.slice(2);
const hostOS = { win32: "windows", darwin: "darwin", linux: "linux" }[process.platform];
const hostArch = { x64: "amd64", arm64: "arm64" }[process.arch];
const [os, arch] = (target ?? `${hostOS}/${hostArch}`).split("/");
if (!["build", "dev", "installer"].includes(mode) ||
    !["windows", "darwin", "linux"].includes(os) || !["amd64", "arm64"].includes(arch) ||
    (mode === "installer" && os !== "windows") || (mode === "dev" && target)) {
  throw new Error("Usage: node scripts/build-desktop.mjs [build|dev|installer] [os/arch]");
}

const wails = process.env.WAILS3 || "wails3";
const config = JSON.parse(readFileSync("wails.json", "utf8"));
const bin = "build/bin";
const release = process.env.RELEASE_TAG;
const tags = [mode === "dev" ? "dev" : "production", process.env.BUILD_TAGS].filter(Boolean).join(",");
const ldflags = ["-s", "-w"];
if (release) ldflags.push("-X", "main.defaultOxeeURL=https://oxee.net", "-X", `main.appVersion=${release}`);
const env = { ...process.env, GOOS: os, GOARCH: arch };
const run = (command, args, options) => execFileSync(command, args, { stdio: "inherit", ...options });

mkdirSync(bin, { recursive: true });
if (mode !== "dev") {
  // npm.cmd is a shell script on Windows.
  if (hostOS === "windows") run("cmd.exe", ["/d", "/c", "npm --prefix frontend run build"]);
  else run("npm", ["--prefix", "frontend", "run", "build"]);
} else {
  mkdirSync("frontend/dist", { recursive: true });
  const placeholder = "frontend/dist/.wails-dev";
  writeFileSync(placeholder, "");
}

let output = mode === "dev" ? `${bin}/ShellAnywhere-dev` : `${bin}/ShellAnywhere`;
let resource;
if (os === "windows") {
  output += (mode === "installer" || arch !== hostArch) ? `-${arch}.exe` : ".exe";
  resource = `shellanywhere_windows_${arch}.syso`;
  ldflags.push("-H", "windowsgui");
}
try {
  if (resource && mode !== "dev") {
    const { companyName, productName, productVersion, comments } = config.info;
    const info = `${bin}/windows-info-${arch}.json`;
    const manifest = `${bin}/windows-${arch}.manifest`;
    writeFileSync(info, JSON.stringify({
      fixed: { file_version: productVersion },
      info: { "0000": { CompanyName: companyName, ProductName: productName,
        ProductVersion: productVersion, FileDescription: productName, Comments: comments } },
    }));
    writeFileSync(manifest, readFileSync("build/windows/wails.exe.manifest", "utf8")
      .replace("{{.Name}}", "ShellAnywhere").replace("{{.Info.ProductVersion}}", productVersion));
    run(wails, ["generate", "syso", "-arch", arch, "-icon", "build/windows/icon.ico",
      "-manifest", manifest, "-info", info, "-out", resource]);
  }
  run("go", ["build", "-tags", tags, "-ldflags", ldflags.join(" "), "-o", output, "."], { env });
} finally {
  if (resource && mode !== "dev") rmSync(resource, { force: true });
}

if (mode === "installer") {
  const installer = "build/windows/installer";
  mkdirSync(`${installer}/tmp`, { recursive: true });
  run(wails, ["generate", "webview2bootstrapper", "-dir", `${installer}/tmp`]);
  run("makensis", [`/DARG_WAILS_${arch.toUpperCase()}_BINARY=..\\..\\bin\\ShellAnywhere-${arch}.exe`,
    "/DREQUEST_EXECUTION_LEVEL=user", "/DWAILS_INSTALL_SCOPE=user",
    `/DINFO_PRODUCTVERSION=${config.info.productVersion}`, "project.nsi"], { cwd: installer });
}

if (os === "darwin" && mode === "build") {
  const contents = `${bin}/Shell Anywhere.app/Contents`;
  mkdirSync(`${contents}/MacOS`, { recursive: true });
  mkdirSync(`${contents}/Resources`, { recursive: true });
  copyFileSync(output, `${contents}/MacOS/ShellAnywhere`);
  run(wails, ["generate", "icons", "-macfilename", `${contents}/Resources/iconfile.icns`,
    "-windowsfilename", `${bin}/icon.ico`]);
  writeFileSync(`${contents}/Info.plist`, readFileSync("build/darwin/Info.plist", "utf8")
    .replaceAll("{{.Info.ProductVersion}}", config.info.productVersion));
  run("codesign", ["--force", "--sign", "-", `${bin}/Shell Anywhere.app`]);
}
