import { Component } from '@angular/core';
import { EnvBadge } from '@gp/shared/env-badge';
import { RouterOutlet } from '@angular/router';
import { DemoAuthenticator } from '@gp/shared/demo-authenticator';
import { DemoInbox } from '@gp/shared/demo-inbox';

@Component({
  selector: 'app-root',
  imports: [EnvBadge, RouterOutlet, DemoInbox, DemoAuthenticator],
  template: `<app-env-badge /><router-outlet /><app-demo-inbox /><app-demo-authenticator />`,
})
export class App {}
