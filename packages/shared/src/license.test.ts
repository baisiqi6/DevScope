import { describe, expect, it } from "vitest";
import { classifyRepositoryLicense } from "./index";

describe("repository license classification", () => {
  it.each([
    ["MIT", undefined, "standard_open_source"],
    ["Apache-2.0", undefined, "standard_open_source"],
    [null, undefined, "no_license"],
    ["NOASSERTION", undefined, "unknown"],
    ["OTHER", undefined, "unknown"],
    [null, "Business Source License 1.1", "source_available"],
    ["OTHER", "This software is not for production use.", "source_available"],
    ["OTHER", "custom terms", "unknown"],
    ["FOO", undefined, "unknown"],
    ["LicenseRef-Proprietary", undefined, "unknown"],
    ["MIT License (custom)", undefined, "unknown"],
    ["BSL-1.1", undefined, "unknown"],
    ["LicenseRef-MITNC-1.0", undefined, "source_available"],
    ["MITNC-1.0", undefined, "source_available"],
    [
      "NOASSERTION",
      "MIT + NO CLAUDE License (MITNC-1.0)\nSPDX-License-Identifier: LicenseRef-MITNC-1.0\n",
      "source_available",
    ],
    ["OTHER", "MIT + NO CLAUDE License\nCopyright (c) 2026 Example", "source_available"],
    [null, "SPDX-License-Identifier: LicenseRef-MITNC-1.0", "source_available"],
    ["OTHER", "MIT License with custom Claude note", "unknown"],
  ] as const)("classifies %p with text %p", (spdx, text, expected) => {
    expect(classifyRepositoryLicense(spdx, text)).toBe(expected);
  });
});
