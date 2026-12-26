export default {
  plugins: {
    "@tailwindcss/postcss": {},
    // The frozen APK uses the phone's installed WebView. Keep Tailwind's
    // cascade order while compiling layers, nesting and colors for older
    // engines; an unsupported @layer otherwise hides every utility rule.
    "postcss-preset-env": {
      browsers: ["Chrome >= 74"],
      stage: 2,
      features: {
        "cascade-layers": true,
        "nesting-rules": true,
        "custom-properties": false,
      },
    },
  },
};
