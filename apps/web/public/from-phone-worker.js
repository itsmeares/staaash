// Takes the files an Android phone's Share button sends to the installed app
// and keeps them in the browser until the page has uploaded them. It only
// covers /from-phone, so no other request goes through it.
self.addEventListener("fetch", (event) => {
  const { method, url } = event.request;
  if (method === "POST" && new URL(url).pathname === "/from-phone") {
    event.respondWith(keep(event.request));
  }
});

async function keep(request) {
  try {
    const kept = await caches.open("from-phone");
    // The body as it came: Chromium's formData() turns a file of about
    // 500 MB or more into an empty one, without an error.
    await kept.put(
      `/from-phone/${crypto.randomUUID()}`,
      new Response(request.body, {
        headers: {
          "content-type": request.headers.get("content-type"),
          "last-modified": new Date().toUTCString(),
        },
      }),
    );
    return Response.redirect("/files", 303);
  } catch {
    const error =
      "This device has no room to pass those files on. Share fewer at a time.";
    return Response.redirect(`/files?${new URLSearchParams({ error })}`, 303);
  }
}
