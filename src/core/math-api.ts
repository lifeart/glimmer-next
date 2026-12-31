import { NS_MATHML } from '@/core/namespaces';
import { ForeignBrowserDOMApi } from './foreign-api';

/** The dom api of MathML content: `ForeignBrowserDOMApi` for the MathML namespace. */
export class MathMLBrowserDOMApi extends ForeignBrowserDOMApi {
  constructor(document: Document) {
    super(document, NS_MATHML);
  }
}
