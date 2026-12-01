declare module "react-dom/client" {
  import type { ReactNode } from "react";
  export function createRoot(container: object): {
    render(children: ReactNode): void;
    unmount(): void;
  };
}
