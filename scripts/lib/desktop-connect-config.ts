// @effect-diagnostics nodeBuiltinImport:off - Packaging inspects emitted JavaScript before shipping it.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export function validateDesktopConnectConfig(
  repoRoot: string,
  env: Readonly<Record<string, string | undefined>>,
) {
  const surfaces = [
    {
      directory: "apps/desktop/dist-electron",
      keys: ["T3CODE_CLERK_PUBLISHABLE_KEY"],
    },
    {
      directory: "apps/server/dist",
      keys: [
        "T3CODE_RELAY_URL",
        "T3CODE_CLERK_PUBLISHABLE_KEY",
        "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
      ],
    },
    {
      directory: "apps/server/dist/client/assets",
      keys: [
        "T3CODE_RELAY_URL",
        "T3CODE_CLERK_PUBLISHABLE_KEY",
        "T3CODE_CLERK_JWT_TEMPLATE",
        "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
      ],
    },
  ];
  for (const { directory, keys } of surfaces) {
    const folder = NodePath.join(repoRoot, directory);
    const sources = NodeFS.readdirSync(folder)
      .filter((name) => /\.(?:cjs|mjs|js)$/.test(name))
      .map((name) => NodeFS.readFileSync(NodePath.join(folder, name), "utf8"));
    const missing = keys.filter((key) => {
      const value = env[key]?.trim();
      return !value || !sources.some((source) => source.includes(JSON.stringify(value)));
    });
    if (missing.length > 0) {
      throw new Error(
        `Connect configuration is missing from ${directory}: ${missing.join(", ")}. Rebuild with 'vp run build:desktop' before packaging.`,
      );
    }
  }
}
