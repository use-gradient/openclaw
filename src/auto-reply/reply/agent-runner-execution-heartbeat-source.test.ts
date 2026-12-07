import { describe } from "vitest";

describe.each(["cli", "embedded"] as const)("%s source delivery", (runtime) => {});
