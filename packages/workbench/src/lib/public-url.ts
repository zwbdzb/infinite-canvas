const base = (import.meta.env?.BASE_URL ?? "/").replace(/\/$/, "");

/** 将 public 目录中的根路径资源转换到当前部署的子路径。 */
export function publicUrl(path: string) {
    return path.startsWith("/") && !path.startsWith("//") ? `${base}${path}` : path;
}
