import { notFound } from "next/navigation";

// A docs site's shape: every page is prerendered from generateStaticParams,
// and anything else must render the not-found page (404) on demand.
const PAGES = { "": "docs index", a: "docs page a", "b/c": "docs page b/c" };

export default async function Page({ params }) {
  const { slug } = await params;
  const key = (slug ?? []).join("/");
  if (!(key in PAGES)) notFound();
  return <h1>{PAGES[key]}</h1>;
}

export function generateStaticParams() {
  return Object.keys(PAGES).map((key) => ({ slug: key ? key.split("/") : [] }));
}
