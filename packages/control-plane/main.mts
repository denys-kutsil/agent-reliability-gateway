try {
  await import("./boom.mts");
} catch (e) {
  console.log("CAUGHT:", (e as Error).message);
}
console.log("after");
