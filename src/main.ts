import { finishApiInitialization, initializeApi } from '@src/infrastructure/prun-api';
import { initializeUI } from '@src/infrastructure/prun-ui';
import { initializeUserData } from '@src/store';
import { initAudioInterceptor } from '@src/infrastructure/prun-ui/audio-interceptor';
import { reportExtensionUserOnStartup } from '@src/infrastructure/org-api/startup-report';
import PmmgMigrationGuide from '@src/components/PmmgMigrationGuide.vue';

async function main() {
  try {
    initAudioInterceptor();
    await initializeApi();
    await initializeUI();

    if (window['PMMG_COLLECTOR_HAS_RUN']) {
      createFragmentApp(PmmgMigrationGuide).before(await $(document, C.App.container));
      finishApiInitialization();
      return;
    }

    console.log(`Refined PrUn ${config.version}`);
    initializeUserData();
    void reportExtensionUserOnStartup();
    features.init();
    xit.init();
  } finally {
    finishApiInitialization();
  }
}

void main();
