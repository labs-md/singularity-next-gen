import { snapshot } from "./seed";
const data = await snapshot();
const assets = new Map<string, {body:string,type:string}>();
for (const [route, file, type] of [["/", "index.html", "text/html"], ["/app.js", "app.js", "text/javascript"], ["/style.css", "style.css", "text/css"]]) {
  assets.set(route, {body:await Bun.file(import.meta.dir + "/" + file).text(),type});
}
assets.set("/snapshot", {body:JSON.stringify(data),type:"application/json"});
const server = Bun.serve({hostname:"127.0.0.1",port:4313,fetch(req) {
  const asset = assets.get(new URL(req.url).pathname);
  return asset ? new Response(asset.body,{headers:{"Content-Type":asset.type+"; charset=utf-8",
    "Cache-Control":"no-store","Content-Security-Policy":"default-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'"}}) :
    new Response("Missing page",{status:404});
}});
console.log("Lantern Rental • " + server.url);
