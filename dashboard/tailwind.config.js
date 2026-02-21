/** @type {import('tailwindcss').Config} */
export default {
  // Only scan files that actually use Tailwind classes.
  // Keeping this tight prevents accidental class-name bloat in the bundle.
  content: [
    "./index.html",
    "./src/**/*.{ts,tsx}",
  ],
  theme: {
    extend: {
      fontFamily: {
        // The dashboard uses a monospace font throughout (matches the spec aesthetic)
        mono: [
          "ui-monospace",
          "SFMono-Regular",
          "Menlo",
          "Monaco",
          "Consolas",
          "Liberation Mono",
          "Courier New",
          "monospace",
        ],
      },
      colors: {
        // Semantic aliases used in the dashboard components
        brand: {
          cyan:  "#22d3ee",   // Active node / connected state
          rose:  "#fb7185",   // Slashed / error state
          amber: "#fbbf24",   // Optimistic window
          emerald: "#34d399", // Settled / success
        },
      },
      animation: {
        // Used by the "Base L2 Connected" ping dot
        ping: "ping 1.5s cubic-bezier(0, 0, 0.2, 1) infinite",
      },
    },
  },
  plugins: [],
};
