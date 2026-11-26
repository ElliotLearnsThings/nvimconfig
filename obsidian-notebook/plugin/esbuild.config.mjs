// Bundles src/main.ts into main.js, the file Obsidian loads. Obsidian supplies
// obsidian, electron and CodeMirror at runtime, so they stay external.
import { builtinModules } from "node:module";
import esbuild from "esbuild";

const watch = process.argv.includes("--watch");
const ctx = await esbuild.context({
  entryPoints: ["src/main.ts"],
  outfile: "main.js",
  bundle: true,
  format: "cjs",
  target: "es2020",
  platform: "browser",
  external: ["obsidian", "electron", "@codemirror/*", "@lezer/*", ...builtinModules],
  logLevel: "info",
  banner: { js: "// Built from src/ by esbuild (npm run build). Do not edit." },
});
if (watch) {
  await ctx.watch();
} else {
  await ctx.rebuild();
  await ctx.dispose();
}
