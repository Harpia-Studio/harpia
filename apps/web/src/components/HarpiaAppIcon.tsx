// The production icon, as GitHub shows the Harpia app, whatever this build's channel.
import appIconUrl from "../../../../assets/prod/harpia-web-apple-touch-180.png";

export function HarpiaAppIcon(props: { readonly className?: string }) {
  return <img src={appIconUrl} alt="" className={props.className} />;
}
