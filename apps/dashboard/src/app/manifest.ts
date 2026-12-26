import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "家庭能源",
    short_name: "家庭能源",
    start_url: "/",
    display: "standalone",
    background_color: "#f8fafc",
    theme_color: "#5c7c89",
    icons: [{ src: "/icons/home-energy.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }],
  };
}
