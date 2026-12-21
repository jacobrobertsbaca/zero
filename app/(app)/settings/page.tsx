import { Suspense } from "react";
import { PageTitle } from "src/components/page-title";
import { SettingsAccounts } from "src/sections/settings/accounts/settings-accounts";
import { SettingsDeleteAccount } from "src/sections/settings/settings-delete-account";
import { SettingsPassword } from "src/sections/settings/password/settings-password";
import { SettingsPlus } from "src/sections/settings/plus/settings-plus";
import { SettingsOffline } from "src/sections/settings/settings-offline";
import { SettingsSection } from "src/sections/settings/settings-section";
import { SettingsSignOut } from "src/sections/settings/settings-sign-out";

export const metadata = {
  title: "Settings",
};

export default function Page() {
  return (
    <div className="flex flex-col gap-8">
      <PageTitle title="Settings" />

      <SettingsOffline>
        <SettingsSection title="External Accounts">
          <SettingsPlus />
          <SettingsAccounts />
        </SettingsSection>

        <SettingsSection title="Account">
          <Suspense>
            <SettingsPassword />
          </Suspense>
          <SettingsSignOut />
          <SettingsDeleteAccount />
        </SettingsSection>
      </SettingsOffline>
    </div>
  );
}
