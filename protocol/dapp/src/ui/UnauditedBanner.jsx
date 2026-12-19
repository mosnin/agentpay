// The banner every page carries. It is not dismissible.
export function UnauditedBanner({ profile }) {
  return (
    <div role="alert" className="border-b border-warning/30 bg-warning/10 px-4 py-2 text-center text-xs font-medium text-warning">
      UNAUDITED TESTNET. PassPay contracts are unaudited and run on local Anvil only in this phase. Nothing is deployed to a public
      network. Do not use real funds.
      {profile && profile.deployed !== true ? ` The ${profile.label ?? profile.name} profile is not deployed, so write actions are off.` : ""}
    </div>
  );
}
