// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createRequire } from "module";

const require_ = createRequire(import.meta.url);
const { validatePackagedCliBundle, validatePackagedTutorialProject } = require_(
  "../validate-extra-resources.js"
);

const createdDirectories: string[] = [];

function createResourcesDirectory(): string {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "nim-tutorial-output-")
  );
  createdDirectories.push(directory);
  return directory;
}

afterEach(() => {
  while (createdDirectories.length > 0) {
    fs.rmSync(createdDirectories.pop()!, { recursive: true, force: true });
  }
});

describe("validatePackagedCliBundle", () => {
  it("rejects packaged output that omitted the nim CLI", () => {
    expect(() => validatePackagedCliBundle(createResourcesDirectory())).toThrow(
      /nim CLI bundle is missing or empty/i
    );
  });

  it("accepts the complete nim CLI ESM bundle", () => {
    const resourcesDirectory = createResourcesDirectory();
    const distDirectory = path.join(resourcesDirectory, "nim", "dist");
    fs.mkdirSync(path.join(distDirectory, "bin"), { recursive: true });
    fs.writeFileSync(path.join(distDirectory, "bin", "cli-bundled.js"), "export {};\n");
    fs.writeFileSync(path.join(distDirectory, "package.json"), '{"type":"module"}');

    expect(() => validatePackagedCliBundle(resourcesDirectory)).not.toThrow();
  });

  it.each([undefined, "{", '{"type":"commonjs"}'])("rejects a missing or invalid ESM manifest (%s)", (manifest) => {
    const resourcesDirectory = createResourcesDirectory();
    const binDirectory = path.join(resourcesDirectory, "nim", "dist", "bin");
    fs.mkdirSync(binDirectory, { recursive: true });
    fs.writeFileSync(path.join(binDirectory, "cli-bundled.js"), "export {};\n");
    if (manifest) fs.writeFileSync(path.join(binDirectory, "..", "package.json"), manifest);

    expect(() => validatePackagedCliBundle(resourcesDirectory)).toThrow(
      /CLI ESM manifest is missing or invalid/i
    );
  });
});

describe("validatePackagedTutorialProject", () => {
  it("rejects packaged output that omitted the tutorial project", () => {
    const resourcesDirectory = createResourcesDirectory();

    expect(() => validatePackagedTutorialProject(resourcesDirectory)).toThrow(
      /packaged tutorial project is missing/i
    );
  });

  it("accepts packaged output containing the tutorial README", () => {
    const resourcesDirectory = createResourcesDirectory();
    const tutorialDirectory = path.join(resourcesDirectory, "tutorial-project");
    fs.mkdirSync(tutorialDirectory);
    fs.writeFileSync(path.join(tutorialDirectory, "README.md"), "# Welcome");

    expect(() =>
      validatePackagedTutorialProject(resourcesDirectory)
    ).not.toThrow();
  });
});
