import { expect, test } from "bun:test";
import { dirname, join, resolve } from "node:path";

test("kernel tests do not depend on the context host", async () => {
  const root = resolve(import.meta.dir, "../kernel");
  const parser = new Bun.Transpiler({ loader: "ts" });
  for await (const file of new Bun.Glob("**/*.test.ts").scan(root)) {
    const imports = parser.scan(await Bun.file(join(root, file)).text()).imports;
    for (const { path } of imports) {
      expect(path.split("/").slice(0, 2).join("/")).not.toBe("@singularity/context");
      if (path.startsWith(".")) {
        const target = resolve(root, dirname(file), path);
        expect(target === import.meta.dir || target.startsWith(import.meta.dir + "/")).toBe(false);
      }
    }
  }
});
