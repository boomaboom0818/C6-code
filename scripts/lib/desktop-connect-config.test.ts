// @effect-diagnostics nodeBuiltinImport:off - Tests create emitted bundle fixtures.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { it, expect } from "vite-plus/test";
import { validateDesktopConnectConfig } from "./desktop-connect-config.ts";

it("rejects a stale server or web bundle even when the desktop has a Clerk key", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "c6-connect-bundle-"));
  const env = {
    T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test_fixture",
    T3CODE_CLERK_JWT_TEMPLATE: "fixture-template",
    T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "fixture-oauth",
    T3CODE_RELAY_URL: "https://relay.example.test",
  };
  const desktop = NodePath.join(root, "apps/desktop/dist-electron");
  const server = NodePath.join(root, "apps/server/dist");
  const web = NodePath.join(server, "client/assets");
  try {
    for (const directory of [desktop, server, web]) {
      NodeFS.mkdirSync(directory, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(directory, "main.js"),
        JSON.stringify(env.T3CODE_CLERK_PUBLISHABLE_KEY),
      );
    }
    expect(() => validateDesktopConnectConfig(root, env)).toThrow(
      "Connect configuration is missing from apps/server/dist:",
    );
    NodeFS.writeFileSync(NodePath.join(server, "main.js"), JSON.stringify(env));
    expect(() => validateDesktopConnectConfig(root, env)).toThrow(
      "Connect configuration is missing from apps/server/dist/client/assets:",
    );
    NodeFS.writeFileSync(NodePath.join(web, "main.js"), JSON.stringify(env));
    expect(() => validateDesktopConnectConfig(root, env)).not.toThrow();
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
