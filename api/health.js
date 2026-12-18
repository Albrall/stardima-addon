import { handleRelayHealth } from '../deploy/vercel/relay-adapter.js';

export default function healthHandler(req, res) {
  return handleRelayHealth(req, res);
}
