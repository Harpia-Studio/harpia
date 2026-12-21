import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentProject } from "@harpia/client-runtime/state/models";
import type { EnvironmentConnectionPhase } from "@harpia/client-runtime/connection";
import { EnvironmentId } from "@harpia/contracts";
import { pullRequestFallbackEnvironment } from "./pullRequestEnvironmentFallback";

const project = (environmentId: string, id: string, canonicalKey: string) =>
  ({
    environmentId,
    id,
    repositoryIdentity: { canonicalKey },
  }) as unknown as EnvironmentProject;

const projects = [
  project("laptop", "harpia", "github.com/Harpia-Studio/harpia"),
  project("desktop", "other", "github.com/Harpia-Studio/other"),
  project("server", "harpia-copy", "github.com/Harpia-Studio/harpia"),
];
const target = {
  environmentId: "laptop",
  projectId: "harpia",
  repository: "Harpia-Studio/harpia",
  host: "github.com",
};
const environment = (
  environmentId: string,
  connectionState: EnvironmentConnectionPhase = "connected",
  isEnabled = true,
) => ({ environmentId: EnvironmentId.make(environmentId), connectionState, isEnabled });

describe("pullRequestFallbackEnvironment", () => {
  it("moves to a connected copy of the repository when the original is down", () => {
    expect(
      pullRequestFallbackEnvironment(target, projects, [
        environment("desktop"),
        environment("server"),
      ]),
    ).toEqual({ environmentId: "server", projectId: "harpia-copy" });
  });

  it("stays put while the original is connected or nothing else holds the repository", () => {
    expect(
      pullRequestFallbackEnvironment(target, projects, [
        environment("laptop"),
        environment("server"),
      ]),
    ).toBe(null);
    expect(pullRequestFallbackEnvironment(target, projects, [environment("desktop")])).toBe(null);
  });
});
