import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export default buildModule("ConfluxiaRelayerManager", (m) => {
  const manager = m.contract("ConfluxiaRelayerManager", [
    m.getParameter("admin"),
    m.getParameter("treasury"),
    m.getParameter("netuid"),
    m.getParameter("delegate"),
    m.getParameter("freezer"),
  ]);
  return { manager };
});
