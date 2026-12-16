import { defineProviderClient } from "@t3tools/provider-core/client";
import { DeepSeekSettings, driver, label } from "./settings.ts";

export const deepSeekClient = defineProviderClient({
  driverKind: driver,
  label,
  settingsSchema: DeepSeekSettings,
  modelFamilies: ["DeepSeek "],
  icon: {
    viewBox: "0 0 32 32",
    fill: { light: "#365DFF", dark: "#799AFF" },
    paths: [
      {
        d: "M1 10Q6 6 13 12L19 17Q21 19 24 17L22 14Q20 11 22 8Q25 9 26 12Q27 8 31 8Q32 13 28 16C26 24 18 28 9 24Q4 22 2 17L8 18Q3 15 1 10ZM11 15A1.5 1.5 0 1 0 14 15A1.5 1.5 0 1 0 11 15Z",
        fillRule: "evenodd",
      },
    ],
  },
});
