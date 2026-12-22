import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListRow } from "../../components/ui/ListRow";
import { savedSshProfiles } from "../../connection/ssh/credentials";
import { isSshSupported } from "../../connection/ssh/native";

type Props = { readonly onOpen: (id: string) => void };

export function SavedSshProfiles(props: Props) {
  return isSshSupported() ? <ProfileList {...props} /> : null;
}

function ProfileList({ onOpen }: Props) {
  const gt = useGT();
  const { profiles, status } = useAtomValue(savedSshProfiles);
  const retry = useAtomRefresh(savedSshProfiles);
  if (status === "error") {
    return (
      <View className="gap-2">
        <AppText>{gt`Could not load SSH profiles.`}</AppText>
        <Button label={gt`Retry`} onPress={retry} />
      </View>
    );
  }
  if (profiles.length === 0) return null;
  return (
    <View collapsable={false} className="gap-3">
      <AppText className="px-1 text-sm font-t3-bold uppercase text-foreground-muted">
        <T>Saved SSH profiles</T>
      </AppText>
      <View collapsable={false} className="overflow-hidden rounded-[24px] bg-grouped-card">
        {profiles.map(({ id, label, target }) => (
          <ListRow
            key={id}
            label={label || target.alias}
            description={label ? target.alias : ""}
            detail={gt`Not connected yet`}
            onPress={() => onOpen(id)}
          />
        ))}
      </View>
    </View>
  );
}
