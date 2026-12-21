/**
 * Tests for the recipe: its phrases, the data it reads, its empty answer, and
 * the manifest that ships it.
 *
 * Run with: make test
 *
 * @module
 */
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1";
import { model } from "./deno_permission_probe.ts";

const root = new URL("../../", import.meta.url);
const recipeFile = "workflow-deno-permission-probe-recipe.yaml";

interface Workflow {
  name: string;
  tags: Record<string, string>;
  jobs: Array<{
    steps: Array<{
      task: {
        modelIdOrName: string;
        methodName: string;
        inputs: Record<string, string>;
      };
    }>;
  }>;
}

const recipeWorkflow = parse(
  await Deno.readTextFile(new URL(`workflows/${recipeFile}`, root)),
) as Workflow;
const recipe = JSON.parse(recipeWorkflow.tags.puddlerouterRecipe);
const pattern = new RegExp(recipe.pattern);
const manifest = parse(
  await Deno.readTextFile(new URL("manifest.yaml", root)),
) as { workflows: string[]; labels: string[]; models: string[] };

Deno.test("AC1, AC2: both agreed phrases match and capture the target", () => {
  for (const target of ["baseline-check", "sshole-local"]) {
    for (const end of ["", "?", ".", " ?", "!"]) {
      const m = `permissions needed by ${target}${end}`.match(pattern);
      assert(m, `${target}${end}`);
      assertEquals(m[recipe.inputs.target.capture], target);
    }
  }
});

Deno.test("phrases for other things, or with more words, don't match", () => {
  for (
    const phrase of [
      "permissions needed by",
      "permissions needed by two words",
      "what permissions needed by baseline-check",
      "permissions needed by ../x",
      "permissions needed by a/b",
      `permissions needed by ${"x".repeat(65)}`,
    ]
  ) {
    assertEquals(pattern.test(phrase), false, phrase);
  }
});

Deno.test("the recipe reads latest's result for the target, one item a line", () => {
  assertEquals(recipe.extension, model.type);
  assertEquals(recipe.inputs.target.as, "word");
  assertEquals(recipe.dataName, "latest-{target}");
  assertEquals(recipe.each, { path: "items", line: "{text}" });
  const task = recipeWorkflow.jobs[0].steps[0].task;
  assertEquals(task.methodName, "latest");
  assertEquals(task.modelIdOrName, "deno-permission-probe-model");
  assertEquals(task.inputs, { target: "${{ inputs.target }}" });
});

Deno.test("AC3: the empty answer is the agreed sentence, exactly", () => {
  assertEquals(recipe.empty, "No probe has been recorded for that yet.");
});

Deno.test("the recipe answers from the agreed spec version", () => {
  assertEquals(recipe.source.version, 2);
  assert(
    String(recipe.source.url).endsWith("b9d29160-1b11-4d13-b12a-0474d9ec0aac"),
  );
});

Deno.test("the recipe workflow has its guardrail limits", () => {
  assert(Number(recipeWorkflow.tags.maxReruns) > 0);
  assert(/^\d+m$/.test(recipeWorkflow.tags.maxWallClock));
});

Deno.test("the manifest ships both workflows, with the recipe and write labels", () => {
  assertEquals(manifest.models, ["deno_permission_probe.ts"]);
  assertEquals(manifest.workflows.sort(), [
    "workflow-deno-permission-probe-recipe.yaml",
    "workflow-deno-permission-probe.yaml",
  ]);
  assertEquals(manifest.labels.sort(), [
    "effects-write",
    "puddlerouter-recipe",
  ]);
});
