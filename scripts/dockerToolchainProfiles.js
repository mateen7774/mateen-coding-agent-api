import { listDockerValidationToolchains } from "../src/services/repositoryDockerToolchainRegistryService.js";

const profiles = listDockerValidationToolchains().map((profile) => ({
  ecosystem: profile.ecosystem,
  image: profile.image,
  command: profile.command,
  workspaceMode: profile.workspaceMode,
  network: profile.network,
  managed: Boolean(profile.managedBuild),
}));

console.table(profiles);
console.log(`Configured Docker profiles: ${profiles.length}`);
console.log("Images are pulled on demand when REPOSITORY_DOCKER_AUTO_PULL=true; managed images are built on demand.");
