import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "tinytraffic",
    compatibilityDate: "2026-12-26",
    entrypoint: "./src/index.ts",
    domains: ["pulse.stursby.com"],
    workersDev: false,
    previewUrls: false,
    assets: { htmlHandling: "none", runWorkerFirst: ["/js/script.js", "/_shell.html"] },
    env: {
      DB: bindings.d1({ name: "tinytraffic", id: "919dbeca-8772-43a9-b70a-d8ef2c6f02c2" }),
      ASSETS: bindings.assets(),
    },
  },
});
