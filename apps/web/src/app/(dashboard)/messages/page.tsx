import { Suspense } from "react";
import { MessagesPage } from "@/components/messages/messages-page";

export const metadata = { title: "Messages" };

export default function Messages() {
  return (
    // The page reads the open conversation from the address.
    <Suspense>
      <MessagesPage />
    </Suspense>
  );
}
