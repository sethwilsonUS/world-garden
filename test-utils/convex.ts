/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import schema from "../convex/schema";

const modules = import.meta.glob([
  "../convex/**/*.ts",
  "../convex/_generated/api.js",
  "!../convex/**/*.test.ts",
]);

export const createTestConvex = () => convexTest(schema, modules);
