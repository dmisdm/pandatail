import { defineConfig } from "@pandacss/dev";

// Everything CSS can't express lives here; pandatail merges it on top.
export default defineConfig({
  theme: {
    extend: {
      textStyles: {
        heading: { value: { fontSize: "2xl", fontWeight: "semibold" } },
      },
    },
  },
});
