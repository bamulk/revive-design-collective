import { PayUnavailable } from "./_PayView";

// A pay link whose invoice no longer exists (or a mistyped link). Shows
// the same page as a link with nothing to pay: it gives nothing away
// about what the link once was.
export default function PayNotFound() {
  return <PayUnavailable />;
}
