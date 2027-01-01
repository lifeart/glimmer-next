import { NS_SVG } from '@/core/namespaces';
import { ForeignBrowserDOMApi } from './foreign-api';

/** The dom api of SVG content: `ForeignBrowserDOMApi` for the SVG namespace. */
export class SVGBrowserDOMApi extends ForeignBrowserDOMApi {
  constructor(document: Document) {
    super(document, NS_SVG);
  }
}
