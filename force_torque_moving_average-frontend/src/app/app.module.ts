import { DoBootstrap, Injector, NgModule } from '@angular/core';
import { FtAverageProgramNodeComponent } from './components/ft-average-program-node/ft-average-program-node.component';
import { FtMovingAverageApplicationNodeComponent } from './components/ft-moving-average-application-node/ft-moving-average-application-node.component';

import { UIAngularComponentsModule } from '@universal-robots/ui-angular-components';
import { BrowserModule } from '@angular/platform-browser';
import { createCustomElement } from '@angular/elements';
import { HttpBackend, HttpClientModule } from '@angular/common/http';
import { TranslateLoader, TranslateModule } from '@ngx-translate/core';
import {MultiTranslateHttpLoader} from 'ngx-translate-multi-http-loader';
import { PATH } from '../generated/contribution-constants';
import {BrowserAnimationsModule} from "@angular/platform-browser/animations";

export const httpLoaderFactory = (http: HttpBackend) =>
    new MultiTranslateHttpLoader(http, [
      { prefix: PATH + '/assets/i18n/', suffix: '.json' },
      { prefix: './ui/assets/i18n/', suffix: '.json' },
    ]);

@NgModule({

  declarations: [
      FtAverageProgramNodeComponent,
      FtMovingAverageApplicationNodeComponent
],
    imports: [
      BrowserModule,
      BrowserAnimationsModule,
      UIAngularComponentsModule,
      HttpClientModule,
      TranslateModule.forRoot({
        loader: { provide: TranslateLoader, useFactory: httpLoaderFactory, deps: [HttpBackend] },
        useDefaultLang: false,
      })
    ],
    providers: [],
})

export class AppModule implements DoBootstrap {
  constructor(private injector: Injector) {
  }

  ngDoBootstrap() {
    const ftaverageprogramnodeComponent = createCustomElement(FtAverageProgramNodeComponent, {injector: this.injector});
    customElements.define('com-universal-robots-force-torque-moving-average-ft-average-program-node', ftaverageprogramnodeComponent);
    const ftmovingaverageapplicationnodeComponent = createCustomElement(FtMovingAverageApplicationNodeComponent, {injector: this.injector});
    customElements.define('com-universal-robots-force-torque-moving-average-ft-moving-average-application-node', ftmovingaverageapplicationnodeComponent);
  }

  // This function is never called, because we don't want to actually use the workers, just tell webpack about them
  registerWorkersWithWebPack() {
    new Worker(new URL('./components/ft-average-program-node/ft-average-program-node.behavior.worker.ts'
        /* webpackChunkName: "ft-average-program-node.worker" */, import.meta.url), {
      name: 'ft-average-program-node',
      type: 'module'
    });
    new Worker(new URL('./components/ft-moving-average-application-node/ft-moving-average-application-node.behavior.worker.ts'
        /* webpackChunkName: "ft-moving-average-application-node.worker" */, import.meta.url), {
      name: 'ft-moving-average-application-node',
      type: 'module'
    });
  }
}
