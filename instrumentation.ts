export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { installDiskCache } = await import("@/lib/disk-cache");
    installDiskCache();
  }
}
