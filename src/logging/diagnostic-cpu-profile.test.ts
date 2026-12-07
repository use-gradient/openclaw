import type { Profiler } from "node:inspector";
import { assert, describe, expect, it } from "vitest";
import { sanitizeDiagnosticCpuProfile } from "./diagnostic-cpu-profile.js";

type ProfileFixture = Profiler.Profile & {
  nodes: [
    Profiler.ProfileNode & { children: number[] },
    Profiler.ProfileNode,
    Profiler.ProfileNode,
  ];
  samples: number[];
  timeDeltas: number[];
};

function profile(): ProfileFixture {
  return {
    nodes: [
      {
        id: 1,
        callFrame: {
          functionName: "(root)",
          scriptId: "0",
          url: "",
          lineNumber: -1,
          columnNumber: -1,
        },
        children: [2, 3],
      },
      {
        id: 2,
        callFrame: {
          functionName: "readRows",
          scriptId: "12",
          url: "/fixture/openclaw/src/state/read.js",
          lineNumber: 20,
          columnNumber: 4,
        },
        hitCount: 2,
        positionTicks: [{ line: 21, ticks: 2 }],
      },
      {
        id: 3,
        callFrame: {
          functionName: "private payload",
          scriptId: "14",
          url: "eval://private-source",
          lineNumber: 0,
          columnNumber: 0,
        },
        deoptReason: "private reason",
      },
    ],
    startTime: 10_000,
    endTime: 5_510_000,
    samples: [2, 3, 2],
    timeDeltas: [10_000, 11_000, 10_000],
  };
}

describe("diagnostic CPU profile sanitizer", () => {
  it.each([8, 12])(
    "attributes identical %i-frame dependency stacks to their nearest application callers",
    (dependencyDepth) => {
      const value = profile();
      const nodes: Profiler.ProfileNode[] = [{ ...value.nodes[0], children: [] }];
      const samples: number[] = [];
      for (const [index, url] of ["src/first.ts", "dist/second.js"].entries()) {
        let parent = nodes[0]!;
        const frames = [
          { ...value.nodes[1].callFrame, functionName: "runBoot" },
          {
            ...value.nodes[1].callFrame,
            functionName: "parseInput",
            url: `/fixture/openclaw/${url}`,
          },
          value.nodes[2].callFrame,
          ...Array.from({ length: dependencyDepth }, () => ({
            ...value.nodes[1].callFrame,
            functionName: "parse",
            url: "/fixture/openclaw/node_modules/@babel/parser/lib/index.js",
          })),
        ];
        for (const callFrame of frames) {
          const node: Profiler.ProfileNode = { id: nodes.length + 1, callFrame };
          (parent.children ??= []).push(node.id);
          nodes.push(node);
          parent = node;
        }
        samples.push(...Array<number>(index + 1).fill(parent.id));
      }
      // Unsampled code can make the native graph exceed the response limit.
      for (let index = 0; index < 3_000; index++) {
        const id = nodes.length + 1;
        nodes[0]!.children!.push(id);
        nodes.push({
          id,
          callFrame: { ...value.nodes[1].callFrame, functionName: "x".repeat(256) },
        });
      }
      const result = sanitizeDiagnosticCpuProfile(
        { ...value, nodes, samples, timeDeltas: samples.map(() => 10_000) },
        "/fixture/openclaw",
        { durationMs: 5_000, startBlockedMs: 0 },
      );
      assert("summary" in result);
      expect(result.summary).toEqual(
        ["dist/second.js", "src/first.ts"].map((url, index) => ({
          sampleCount: 2 - index,
          elidedFrameCount: dependencyDepth - 8 + 1,
          stack: [
            ...Array.from({ length: 8 }, () =>
              expect.objectContaining({ functionName: "[dep:@babel/parser]" }),
            ),
            expect.objectContaining({ functionName: "parseInput", url: `openclaw:${url}` }),
          ],
        })),
      );
      expect(result.omittedSampleCount).toBe(0);
      expect(JSON.stringify(result)).not.toMatch(/fixture|private|runBoot/);
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(1024 * 1024);
    },
  );

  it.each([
    { pathLength: 120, stackDepth: 30 },
    { pathLength: 1_100, stackDepth: 8 },
  ])(
    "bounds ranked summaries with $pathLength-character code paths",
    ({ pathLength, stackDepth }) => {
      const value = profile();
      const nodes: Profiler.ProfileNode[] = [{ ...value.nodes[0], children: [] }];
      const samples: number[] = [];
      for (let branch = 0; branch < 200; branch++) {
        let parent = nodes[0]!;
        for (let depth = 0; depth < stackDepth; depth++) {
          const node: Profiler.ProfileNode = {
            id: nodes.length + 1,
            callFrame: {
              ...value.nodes[1].callFrame,
              scriptId: String(branch + 1),
              url: `/fixture/openclaw/src/${"x".repeat(pathLength)}.js`,
            },
          };
          (parent.children ??= []).push(node.id);
          nodes.push(node);
          parent = node;
        }
        samples.push(parent.id);
      }
      // The hottest stack is last in native order; ranking must retain it first.
      samples.push(...Array<number>(20).fill(samples.at(-1)!));
      const result = sanitizeDiagnosticCpuProfile(
        { ...value, nodes, samples, timeDeltas: samples.map(() => 10_000) },
        "/fixture/openclaw",
        { durationMs: 5_000, startBlockedMs: 0 },
      );
      assert("summary" in result);
      expect(result.profile).toBeUndefined();
      expect(result.summary[0]).toMatchObject({ sampleCount: 21 });
      expect(result.summary.every((row) => row.stack.length === 8)).toBe(true);
      expect(result.summary.length).toBeLessThanOrEqual(128);
      expect(result.summary.length).toBeGreaterThan(0);
      expect(result.omittedSampleCount).toBeGreaterThan(0);
      expect(
        result.summary.reduce((sum, row) => sum + row.sampleCount, result.omittedSampleCount),
      ).toBe(220);
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(1024 * 1024);
    },
  );
});
