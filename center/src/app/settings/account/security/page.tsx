import { PasscodeView } from "./PasscodeView";
import { PasswordSection } from "./PasswordSection";

export const metadata = { title: "Passcode & password" };

export default function SecurityPage() {
  return (
    <>
      <PasscodeView />
      <PasswordSection realm={process.env.KEYCLOAK_REALM ?? "humane"} />
    </>
  );
}
