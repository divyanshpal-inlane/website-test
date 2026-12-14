import React from "react";
import { createClient } from "contentful";
import { Link } from "react-router-dom";

// The router imports both blog pages even when opening a booking URL.
const accessToken = import.meta.env.VITE_CONTENTFUL_ACCESS_TOKEN?.trim();
export const contentfulClient = accessToken
  ? createClient({ space: "m7qe3du2pj2h", accessToken })
  : null;

export function BlogUnavailable() {
  return (
    <div className="min-h-[50vh] flex flex-col items-center justify-center gap-4 px-4 text-center">
      <h1 className="text-2xl font-bold">The blog is temporarily unavailable.</h1>
      <Link className="underline" to="/">Back to home</Link>
    </div>
  );
}
