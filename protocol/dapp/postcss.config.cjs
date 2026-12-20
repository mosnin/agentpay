// PostCSS for the dApp: Tailwind with the dApp's own config, then autoprefixer.
const path = require("node:path");

module.exports = {
  plugins: [require("tailwindcss")({ config: path.join(__dirname, "tailwind.config.cjs") }), require("autoprefixer")],
};
