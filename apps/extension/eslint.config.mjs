import { config } from "@repo/eslint-config/base";

export default [...config, { files: ["build.mjs"], languageOptions: { globals: { process: "readonly", console: "readonly" } } }];
