//
//  SafariWebExtensionHandler.swift
//  Shared (Extension)
//
//  pocagi verify asks for no nativeMessaging permission, so nothing should reach this handler. If something does,
//  it answers with an empty reply and logs nothing: the extension's checks run entirely in its background worker.
//

import SafariServices

class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {

    func beginRequest(with context: NSExtensionContext) {
        context.completeRequest(returningItems: [NSExtensionItem()], completionHandler: nil)
    }

}
